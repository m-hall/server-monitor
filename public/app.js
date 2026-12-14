'use strict';

const DEFAULT_POLL_MS = 5000; // until the server says otherwise (Settings)
const $ = (id) => document.getElementById(id);

const state = {
  csrf: null,
  features: { killScope: 'any', canEdit: true },
  tab: 'services',
  apps: [],
  rawApps: new Map(), // id -> stored definition, for the editor
  procs: [],
  expanded: new Set(),
  editingId: null,
  pollMs: DEFAULT_POLL_MS,
};
let timer = null;

// ---------- helpers ----------

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    if (state.csrf) headers['X-CSRF-Token'] = state.csrf;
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

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function banner(message) {
  $('banner').textContent = message || '';
  $('banner').hidden = !message;
}

function formatMem(kb) {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  return `${Math.round(kb / 1024)} MB`;
}

// ps etime: [[dd-]hh:]mm:ss
function formatUptime(etime) {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!m) return etime;
  const [d, h, min, s] = [m[1] || 0, m[2] || 0, m[3], m[4]].map(Number);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${min}m`;
  if (min) return `${min}m ${s}s`;
  return `${s}s`;
}

function stateLabel(p) {
  if (p.flags.length) return p.flags.join(', ');
  const c = p.stat[0];
  return { R: 'running', S: 'sleeping', I: 'idle' }[c] || p.stat;
}

function shellQuote(s) {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function slugify(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'service';
}

function uniqueId(base) {
  const taken = new Set(state.apps.map((a) => a.id));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base}-${i}`)) i += 1;
  return `${base}-${i}`;
}

// ---------- views ----------

function showLogin() {
  clearTimeout(timer);
  state.csrf = null;
  $('dashboard').hidden = true;
  $('login').hidden = false;
  $('login-form').elements.password.value = '';
  if ($('editor').open) $('editor').close();
}

function showDashboard() {
  $('login').hidden = true;
  $('dashboard').hidden = false;
  $('add-service').hidden = !state.features.canEdit;
  $('settings').hidden = !state.features.canEdit;
  selectTab(state.tab);
}

function selectTab(tab) {
  state.tab = tab;
  for (const name of ['services', 'processes']) {
    $(`view-${name}`).hidden = name !== tab;
    $(`tab-${name}`).setAttribute('aria-selected', String(name === tab));
  }
  refresh();
}

async function refresh() {
  clearTimeout(timer);
  try {
    if (state.tab === 'services') {
      const [{ apps, pollSeconds }, config] = await Promise.all([api('/api/apps'), api('/api/config')]);
      state.apps = apps;
      if (pollSeconds) state.pollMs = pollSeconds * 1000; // changed in Settings, here or on another device
      state.rawApps = new Map(config.apps.map((a) => [a.id, a]));
      renderServices();
    } else {
      state.procs = (await api(`/api/processes${$('proc-mine').checked ? '' : '?all=1'}`)).processes;
      renderProcesses();
    }
    $('updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
    banner('');
  } catch (err) {
    if (err.status !== 401) banner(err.status ? err.message : `Cannot reach the server: ${err.message}`);
  }
  if (!$('dashboard').hidden) timer = setTimeout(refresh, state.pollMs);
}

// ---------- services ----------

function renderServices() {
  $('empty').hidden = state.apps.length > 0;
  $('apps').replaceChildren(...state.apps.map(serviceCard));
}

function serviceCard(app) {
  const li = el('li', `card app ${app.status}`);
  const info = el('div', 'info');
  info.append(el('div', 'name', app.name));
  if (app.description) info.append(el('div', 'sub', app.description));
  info.append(el('div', 'sub', app.detail));
  if (app.lastStart && app.lastStart.failed) info.append(el('div', 'sub failed', app.lastStart.message));
  if (!app.affectsStatus) {
    const badge = el('span', 'badge', 'dashboard only');
    badge.title = 'Checked only while this page is open; not counted in the menu bar status';
    info.querySelector('.name').append(' ', badge);
  }

  const right = el('div');
  right.append(el('div', 'state', app.status));
  li.append(el('span', 'dot'), info, right);

  const actions = el('div', 'actions-row');
  const quitAllowed = state.features.killScope !== 'off';
  if (app.status === 'offline' && app.canStart) actions.append(button('Start', 'primary small', () => startApp(app)));
  if (app.status === 'unresponsive' && app.canQuit && quitAllowed) {
    actions.append(button('Quit', 'small', () => quitApp(app, false)));
    actions.append(button('Force quit', 'danger small', () => quitApp(app, true)));
  }
  const open = state.expanded.has(app.id);
  actions.append(button(open ? 'Hide details' : 'Details', 'small', () => {
    if (open) state.expanded.delete(app.id);
    else state.expanded.add(app.id);
    renderServices();
  }));
  right.append(actions);

  if (open) li.append(serviceDetails(app, quitAllowed));
  return li;
}

function serviceDetails(app, quitAllowed) {
  const box = el('div', 'details');
  if (app.processes.length === 0) {
    box.append(el('div', 'sub', 'No running process is associated with this service.'));
  }
  for (const p of app.processes) {
    const line = el('div', 'proc-line');
    const label = el('span', 'mono', `pid ${p.pid} · ${stateLabel(p)} · ${p.cpu.toFixed(1)}% CPU · ${formatMem(p.rssKb)} · up ${formatUptime(p.etime)}`);
    if (p.flags.length) label.classList.add('flag');
    line.append(label);
    box.append(line);
  }
  const row = el('div', 'actions-row');
  if (app.canQuit && quitAllowed && app.status !== 'unresponsive') {
    row.append(button('Quit', 'small', () => quitApp(app, false)));
    row.append(button('Force quit', 'danger small', () => quitApp(app, true)));
  }
  if (state.features.canEdit) row.append(button('Edit', 'small', () => openEditor(state.rawApps.get(app.id))));
  box.append(row);
  return box;
}

async function startApp(app) {
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/start`, { method: 'POST', body: {} });
    banner('');
  } catch (err) {
    banner(`Could not start ${app.name}: ${err.message}`);
  }
  refresh();
}

async function quitApp(app, force) {
  const verb = force ? 'Force quit (SIGKILL)' : 'Quit (SIGTERM)';
  const extra = force ? '\n\nThe process is killed immediately and cannot save its work.' : '';
  if (!confirm(`${verb} all processes of "${app.name}"?${extra}`)) return;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/quit`, { method: 'POST', body: { force } });
    banner('');
  } catch (err) {
    banner(`Could not quit ${app.name}: ${err.message}`);
  }
  refresh();
}

// ---------- processes ----------

function renderProcesses() {
  const q = $('proc-filter').value.trim().toLowerCase();
  const sort = $('proc-sort').value;
  const sorters = {
    cpu: (a, b) => b.cpu - a.cpu,
    mem: (a, b) => b.rssKb - a.rssKb,
    name: (a, b) => a.name.localeCompare(b.name),
    pid: (a, b) => a.pid - b.pid,
  };
  const matches = state.procs
    .filter((p) => !q || `${p.name} ${p.pid} ${p.ports.join(' ')} ${p.command}`.toLowerCase().includes(q))
    .sort(sorters[sort]);
  const shown = matches.slice(0, 300);
  $('proc-count').textContent =
    `${matches.length} process${matches.length === 1 ? '' : 'es'}` + (matches.length > shown.length ? ` (showing ${shown.length}; use the filter)` : '');
  $('proc-rows').replaceChildren(...shown.map(processRow));
}

function processRow(p) {
  const tr = el('tr');
  const name = el('td');
  name.append(document.createTextNode(p.name));
  for (const id of p.monitoredBy) name.append(' ', el('span', 'badge', `monitored: ${id}`));
  const cmd = el('span', 'cmd', p.command);
  cmd.title = p.command;
  name.append(cmd);

  const st = el('td', p.flags.length ? 'flag' : '', stateLabel(p));
  const actions = el('td', 'row-actions');
  if (state.features.canEdit && p.mine) actions.append(button('Monitor', 'small', () => monitorProcess(p)));
  if (p.killable) {
    actions.append(button('Quit', 'small', () => quitProcess(p, false)));
    actions.append(button('Force quit', 'danger small', () => quitProcess(p, true)));
  }
  tr.append(
    name,
    el('td', 'num', String(p.pid)),
    st,
    el('td', 'num', `${p.cpu.toFixed(1)}%`),
    el('td', 'num', formatMem(p.rssKb)),
    el('td', 'num', formatUptime(p.etime)),
    el('td', '', p.ports.join(', ')),
    actions,
  );
  return tr;
}

async function quitProcess(p, force) {
  const verb = force ? 'Force quit (SIGKILL)' : 'Quit (SIGTERM)';
  const extra = force ? '\n\nIt is killed immediately and cannot save its work.' : '';
  if (!confirm(`${verb} ${p.name} (pid ${p.pid})?${extra}`)) return;
  try {
    await api(`/api/processes/${p.pid}/quit`, { method: 'POST', body: { force, started: p.started } });
    banner('');
  } catch (err) {
    banner(`Could not quit ${p.name}: ${err.message}`);
  }
  refresh();
}

// Pre-fills the editor from a running process.
function monitorProcess(p) {
  const bundle = /^(.*?\.app)\//.exec(p.command);
  const prefill = {
    id: uniqueId(slugify(p.name)),
    name: p.name,
    check: p.ports.length
      ? { type: 'port', port: p.ports[0] }
      : { type: 'process', name: p.name },
    start: bundle ? `open -a ${shellQuote(bundle[1])}` : p.command,
  };
  if (p.ports.length) prefill.process = { name: p.name };
  openEditor(null, prefill, 'Filled in from the running process. Check the start command before saving. For programs started with arguments it is only a guess.');
}

// ---------- editor ----------

const form = () => $('editor-form');
const fields = () => form().elements; // form.name / form.id are the <form>'s own attributes, so always go through .elements

function syncEditorGroups() {
  const type = fields().checkType.value;
  for (const group of form().querySelectorAll('[data-for]')) group.hidden = group.dataset.for !== type;
  for (const group of form().querySelectorAll('[data-for-not]')) group.hidden = group.dataset.forNot === type;
}

function setMatcher(f, prefix, matcher) {
  f[`${prefix}MatchBy`].value = matcher && matcher.pattern ? 'pattern' : 'name';
  f[`${prefix}MatchValue`].value = matcher ? matcher.name || matcher.pattern || '' : '';
}

function openEditor(app, prefill, hint) {
  const f = fields();
  const isNew = !app;
  const src = app || prefill || { check: { type: 'process' } };
  state.editingId = isNew ? null : app.id;
  form().reset();
  $('editor-title').textContent = isNew ? 'Add service' : `Edit ${app.name}`;
  $('editor-hint').textContent = hint || '';
  $('editor-hint').hidden = !hint;
  $('editor-error').textContent = '';
  $('editor-delete').hidden = isNew;

  f.name.value = src.name || '';
  f.id.value = src.id || '';
  f.id.readOnly = !isNew;
  f.description.value = src.description || '';
  f.checkType.value = src.check.type;
  setMatcher(f, 'check', src.check);
  f.host.value = src.check.host && src.check.host !== '127.0.0.1' ? src.check.host : '';
  f.port.value = src.check.port || '';
  f.url.value = src.check.url || '';
  f.expectStatus.value = src.check.expectStatus || '';
  f.insecure.checked = Boolean(src.check.insecure);
  setMatcher(f, 'proc', src.process);
  f.start.value = src.start || '';
  f.cwd.value = src.cwd || '';
  f.startGraceSeconds.value = src.startGraceSeconds === undefined ? 30 : src.startGraceSeconds;
  f.affectsStatus.checked = src.affectsStatus !== false;
  syncEditorGroups();
  $('editor').showModal();
  (isNew ? f.name : f.password).focus();
}

function matcherFrom(f, prefix) {
  const value = f[`${prefix}MatchValue`].value.trim();
  if (!value) return undefined;
  return { [f[`${prefix}MatchBy`].value]: value };
}

function appFromForm() {
  const f = fields();
  const type = f.checkType.value;
  let check;
  if (type === 'process') {
    check = { type, ...(matcherFrom(f, 'check') || {}) };
  } else if (type === 'port') {
    check = { type, host: f.host.value.trim() || undefined, port: Number(f.port.value) };
  } else {
    check = { type, url: f.url.value.trim() };
    if (f.expectStatus.value) check.expectStatus = Number(f.expectStatus.value);
    if (f.insecure.checked) check.insecure = true;
  }
  const app = {
    id: f.id.value.trim(),
    name: f.name.value.trim(),
    description: f.description.value.trim() || undefined,
    check,
    start: f.start.value.trim() || undefined,
    cwd: f.cwd.value.trim() || undefined,
    startGraceSeconds: Number(f.startGraceSeconds.value),
    affectsStatus: f.affectsStatus.checked,
  };
  if (type !== 'process') app.process = matcherFrom(f, 'proc');
  return app;
}

fields().checkType.addEventListener('change', syncEditorGroups);
fields().name.addEventListener('input', () => {
  const { id, name } = fields();
  if (state.editingId === null && !id.dataset.touched) id.value = uniqueId(slugify(name.value));
});
fields().id.addEventListener('input', () => { fields().id.dataset.touched = '1'; });
$('editor-cancel').addEventListener('click', () => $('editor').close());

form().addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = fields();
  $('editor-error').textContent = '';
  const app = appFromForm();
  try {
    await api(`/api/config/apps/${encodeURIComponent(app.id)}`, { method: 'PUT', body: { app, password: f.password.value } });
    $('editor').close();
    refresh();
  } catch (err) {
    $('editor-error').textContent = err.message;
  }
});

$('editor-delete').addEventListener('click', async () => {
  const id = state.editingId;
  if (!confirm(`Stop monitoring "${id}"? This only removes it from the list; the program itself is not touched.`)) return;
  try {
    await api(`/api/config/apps/${encodeURIComponent(id)}`, { method: 'DELETE', body: { password: fields().password.value } });
    state.expanded.delete(id);
    $('editor').close();
    refresh();
  } catch (err) {
    $('editor-error').textContent = err.message;
  }
});

$('editor').addEventListener('close', () => {
  fields().password.value = ''; // never leave the password sitting in the DOM
  delete fields().id.dataset.touched;
});

// ---------- settings ----------

const settingsForm = () => $('settings-form').elements;

async function openSettings() {
  $('settings-error').textContent = '';
  try {
    const { polling } = await api('/api/config');
    settingsForm().dashboardSeconds.value = polling.dashboardSeconds;
    settingsForm().menuBarSeconds.value = polling.menuBarSeconds;
  } catch (err) {
    banner(`Could not load settings: ${err.message}`);
    return;
  }
  $('settings-dialog').showModal();
  settingsForm().dashboardSeconds.focus();
}

$('settings').addEventListener('click', openSettings);
$('settings-cancel').addEventListener('click', () => $('settings-dialog').close());
$('settings-dialog').addEventListener('close', () => { settingsForm().password.value = ''; });
$('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = settingsForm();
  $('settings-error').textContent = '';
  try {
    const { polling } = await api('/api/config/polling', {
      method: 'PUT',
      body: {
        polling: { dashboardSeconds: Number(f.dashboardSeconds.value), menuBarSeconds: Number(f.menuBarSeconds.value) },
        password: f.password.value,
      },
    });
    state.pollMs = polling.dashboardSeconds * 1000;
    $('settings-dialog').close();
    refresh(); // restarts the timer at the new rate
  } catch (err) {
    $('settings-error').textContent = err.message;
  }
});

// ---------- wiring ----------

$('add-service').addEventListener('click', () => openEditor(null));
$('tab-services').addEventListener('click', () => selectTab('services'));
$('tab-processes').addEventListener('click', () => selectTab('processes'));
$('proc-filter').addEventListener('input', renderProcesses);
$('proc-sort').addEventListener('change', renderProcesses);
$('proc-mine').addEventListener('change', refresh);

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  $('login-error').textContent = '';
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: { username: f.username.value, password: f.password.value },
    });
    state.csrf = data.csrf;
    state.features = data.features;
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
    const me = await api('/api/me');
    state.csrf = me.csrf;
    state.features = me.features;
    showDashboard();
  } catch {
    showLogin();
  }
})();
